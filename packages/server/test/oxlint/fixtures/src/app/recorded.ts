import { metrics, SpanStatusCode, trace } from 'basalt-server/telemetry'

export const parts = [metrics, SpanStatusCode, trace]
