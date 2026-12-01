/** The app's telemetry against a stub OTLP receiver. */
import { expect, test } from 'bun:test'
import { parseEnv } from '../src/env.ts'
import { startAppTelemetry } from '../src/telemetry.ts'

test('sends the uptime gauge with the resource attributes', async () => {
  const metrics = Promise.withResolvers<{ body: string; key: string | null }>()
  const receiver = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/metrics') {
        // Protobuf carries its strings as they are, so the names can be read from the bytes.
        metrics.resolve({ body: await request.text(), key: request.headers.get('x-key') })
      }
      return new Response()
    },
  })
  const telemetry = startAppTelemetry(
    parseEnv({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      API_TOKENS: `ci:${'a'.repeat(32)}`,
      APP_ENV: 'prod',
      GIT_SHA: '0123456789abcdef',
      HOST_LABEL: 'example-host',
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url.href,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-key=example',
    }),
    50,
  )
  try {
    const { body, key } = await metrics.promise
    for (const text of [
      'process.uptime',
      'service.name',
      'basalt-reference',
      'service.namespace',
      'service.version',
      '0123456',
      'deployment.environment.name',
      'prod',
      'host.name',
      'example-host',
    ]) {
      expect(body).toContain(text)
    }
    expect(body).not.toContain('01234567')
    expect(key).toBe('example')
  } finally {
    await telemetry.shutdown()
    await receiver.stop(true)
  }
}, 10_000)
