/** Spike S1: how long a shutdown takes with no bound of ours. Run by hand: `bun <this file>`. */
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'

async function unbounded(name: string, port: number) {
  const exporter = new OTLPTraceExporter({ url: `http://127.0.0.1:${port}/v1/traces` })
  const provider = new TracerProvider({ spanProcessors: [new BatchSpanProcessor({ exporter })] })
  provider.getTracer('flush').startSpan('one').end()
  const began = performance.now()
  const outcome = await provider.shutdown().then(
    () => 'resolved',
    (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
  )
  console.log(
    `FIGURE unbounded ${name}: ${outcome} after ${Math.round(performance.now() - began)} ms`,
  )
}

const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
const refusing = closed.port
closed.stop(true)
const hanging = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })

await Promise.all([unbounded('refused', refusing), unbounded('hanging', hanging.port)])
hanging.stop(true)
process.exit(0)
