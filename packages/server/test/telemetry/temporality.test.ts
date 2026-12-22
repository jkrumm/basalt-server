import { expect, test } from 'bun:test'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'

import { exportTemporality } from '../../src/telemetry/temporality.ts'

test('counters and histograms export what changed, an up-down counter its total', async () => {
  const exporter = exportTemporality(new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE))
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })
  const provider = new MeterProvider({ readers: [reader] })
  const meter = provider.getMeter('test')
  meter.createCounter('count').add(1)
  meter.createHistogram('duration').record(5)
  meter.createUpDownCounter('open').add(1)
  meter.createObservableCounter('seen').addCallback((counter) => counter.observe(3))

  await reader.forceFlush()
  await reader.forceFlush()
  await provider.shutdown()

  const exported = exporter.getMetrics().map((batch) =>
    Object.fromEntries(
      batch.scopeMetrics
        .flatMap((scope) => scope.metrics)
        .map((metric) => {
          const value = metric.dataPoints[0]?.value
          return [metric.descriptor.name, typeof value === 'object' ? value.count : value]
        }),
    ),
  )
  expect(exported[0]).toEqual({ count: 1, duration: 1, open: 1, seen: 3 })
  expect(exported[1]).toEqual({ open: 1, seen: 0 })
})
