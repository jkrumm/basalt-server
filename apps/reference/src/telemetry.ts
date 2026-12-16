/** What this app says about itself to the telemetry bootstrap. */
import { dropLogErrorMessages, startTelemetry, type Telemetry } from 'basalt-server/telemetry'
import type { Env } from './core/env.ts'

export function startAppTelemetry(env: Env, metricIntervalMs?: number): Telemetry {
  return startTelemetry({
    serviceName: 'basalt-reference',
    namespace: 'basalt',
    appEnv: env.appEnv,
    gitSha: env.version,
    hostName: env.hostLabel,
    endpoint: env.otlpEndpoint,
    headers: env.otlpHeaders,
    metricIntervalMs,
    // A query's error carries its parameters in the message, and those are what a user typed.
    logRecordProcessors: [dropLogErrorMessages],
  })
}
