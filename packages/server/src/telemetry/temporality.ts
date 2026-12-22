/** How a metric exporter reports each instrument, for `startTelemetry` and the recording a test reads. */
import { AggregationTemporality, InstrumentType } from '@opentelemetry/sdk-metrics'

type Selects = { selectAggregationTemporality(type: InstrumentType): AggregationTemporality }

const COUNTS: ReadonlySet<InstrumentType> = new Set([
  InstrumentType.COUNTER,
  InstrumentType.OBSERVABLE_COUNTER,
  InstrumentType.HISTOGRAM,
])

function deltaFor<Exporter extends Selects>(
  exporter: Exporter,
  isDelta: (type: InstrumentType) => boolean,
): Exporter {
  const select = exporter.selectAggregationTemporality.bind(exporter)
  exporter.selectAggregationTemporality = (instrumentType) =>
    isDelta(instrumentType) ? AggregationTemporality.DELTA : select(instrumentType)
  return exporter
}

/**
 * Under cumulative temporality the SDK repeats every attribute set an observable gauge ever observed, at its
 * last value. Delta sends only what the current collection observed. A gauge point carries no temporality, so
 * nothing else changes on the wire.
 */
export function deltaObservableGauges<Exporter extends Selects>(exporter: Exporter): Exporter {
  return deltaFor(exporter, (type) => type === InstrumentType.OBSERVABLE_GAUGE)
}

/**
 * What `startTelemetry` exports: observable gauges as above, and counters and histograms as the change since the
 * last export. A running total has no earlier sample in a new process, so a store that reads growth between two
 * samples drops what the process counted before its first export. Up-down counters stay totals.
 */
export function exportTemporality<Exporter extends Selects>(exporter: Exporter): Exporter {
  return deltaFor(deltaObservableGauges(exporter), (type) => COUNTS.has(type))
}
