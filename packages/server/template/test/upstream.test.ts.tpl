/** The service under a TestClock: its time limit passes when the test says so, and nothing waits for it. */
import { until } from 'basalt-server/test'
import { testRuntime } from 'basalt-server/test/effect'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { clientAnswering } from '../src/services/fakes.ts'
import { checkUpstream, Upstream } from '../src/services/upstream.ts'

const START = '2026-03-01T10:00:00.000Z'
const URL = 'https://example.com/status'

/** The service on a client whose remote does `answer`; `asked` counts the requests that reached it. */
function service(answer: () => Effect.Effect<Response>) {
  let asked = 0
  const client = clientAnswering(() => {
    asked += 1
    return answer()
  })
  return { layer: Upstream.layer(URL).pipe(Layer.provide(client)), asked: () => asked }
}

test.each([204, 503])('answers the status the remote gives: %i', async (status) => {
  const { layer } = service(() => Effect.succeed(new Response(null, { status })))
  const { run } = await testRuntime(layer, { start: START })
  expect(await run(checkUpstream())).toEqual({ status })
})

test('a remote that never answers is unavailable after 8 seconds, not before', async () => {
  const { layer, asked } = service(() => Effect.never)
  const { run, advance } = await testRuntime(layer, { start: START })
  let settled = false
  const outcome = run(Effect.flip(checkUpstream())).finally(() => {
    settled = true
  })
  await until(() => asked() > 0, 'the request to be sent')
  await advance(7_999)
  expect(settled).toBe(false)
  await advance(1)
  expect(await outcome).toMatchObject({ _tag: 'UpstreamUnavailable' })
})

test('the live layer asks over the network, on the real clock', async () => {
  const remote = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(null, { status: 202 }),
  })
  const runtime = ManagedRuntime.make(Upstream.live(remote.url.origin))
  try {
    expect(await runtime.runPromise(checkUpstream())).toEqual({ status: 202 })
  } finally {
    await runtime.dispose()
    await remote.stop(true)
  }
})
