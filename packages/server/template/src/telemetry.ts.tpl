/** What this server says about itself to the telemetry bootstrap. */
import { dropLogErrorMessages, startTelemetry, type Telemetry } from 'basalt-server/telemetry'
import type { Env } from './core/env.ts'

export function startAppTelemetry(env: Env): Telemetry {
  return startTelemetry({
    serviceName: '{{name}}',
    namespace: '{{name}}',
    appEnv: env.appEnv,
    gitSha: env.version,
    hostName: env.hostLabel,
    endpoint: env.otlpEndpoint,
    headers: env.otlpHeaders,
    // An error's message can hold what a user typed: exported log records leave without it, the console keeps it.
    logRecordProcessors: [dropLogErrorMessages],
  })
}
