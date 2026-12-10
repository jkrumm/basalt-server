/** How late the event loop runs a timer: the sign of work that blocks every request. */
import type { Meter, ObservableCallback } from '@opentelemetry/api'

const SAMPLE_MS = 1000

/**
 * Reports `basalt.event_loop.lag`: the latest a 1 s timer fired since the previous collection. A maximum, so one
 * stall cannot hide inside a long export interval. Returns the stop.
 */
export function observeEventLoopLag(meter: Meter): () => void {
  let due = performance.now() + SAMPLE_MS
  let worst = 0
  const timer = setInterval(() => {
    const now = performance.now()
    worst = Math.max(worst, now - due)
    due = now + SAMPLE_MS
  }, SAMPLE_MS)
  timer.unref()
  const gauge = meter.createObservableGauge('basalt.event_loop.lag', { unit: 'ms' })
  const report: ObservableCallback = (result) => {
    result.observe(worst)
    worst = 0
  }
  gauge.addCallback(report)
  return () => {
    clearInterval(timer)
    gauge.removeCallback(report)
  }
}
