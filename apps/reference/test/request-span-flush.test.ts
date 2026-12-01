/** Spike S1, pass mark 6: the flush ends within 2 s against an exporter that cannot deliver. */
import { expect, test } from 'bun:test'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { shutdownWithin } from '../src/telemetry/flush.ts'

const BOUND_MS = 1500

/** A port that was free a moment ago: connecting to it is refused. */
function refusingPort() {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const { port } = listener
  listener.stop(true)
  return port
}

async function flush(port: number) {
  const exporter = new OTLPTraceExporter({ url: `http://127.0.0.1:${port}/v1/traces` })
  const provider = new TracerProvider({ spanProcessors: [new BatchSpanProcessor({ exporter })] })
  provider.getTracer('flush').startSpan('one').end()
  const began = performance.now()
  const outcome = await shutdownWithin(provider, BOUND_MS)
  return { outcome, ms: Math.round(performance.now() - began) }
}

test('6: an endpoint that refuses connections', async () => {
  const result = await flush(refusingPort())
  console.log(`FIGURE flush refused: ${JSON.stringify(result)}`)
  expect(result.ms).toBeLessThan(2000)
})

test('6: an endpoint that accepts and never answers', async () => {
  let accepted = 0
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open: () => void accepted++,
      data() {},
    },
  })
  const result = await flush(listener.port)
  console.log(`FIGURE flush hanging: ${JSON.stringify({ ...result, accepted })}`)
  listener.stop(true)
  expect(accepted).toBeGreaterThan(0)
  expect(result.outcome).toBe('timed out')
  expect(result.ms).toBeLessThan(2000)
})
