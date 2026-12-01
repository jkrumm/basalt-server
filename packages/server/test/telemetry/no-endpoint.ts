/** Run as a process by `start.test.ts`: it never calls `shutdown()`. */
import { logs, trace } from '@opentelemetry/api'

import { startTelemetry } from '../../src/telemetry/index.ts'

startTelemetry({
  serviceName: 'example-server',
  namespace: 'example',
  appEnv: 'dev',
  hostName: 'example-host',
  metricIntervalMs: 10,
})
trace.getTracer('test').startSpan('work').end()
logs.getLogger('test').emit({ body: 'working' })
console.log('done')
