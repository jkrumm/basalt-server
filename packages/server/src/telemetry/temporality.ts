/** How a metric exporter reports each instrument, for `startTelemetry` and the recording a test reads. */
import { AggregationTemporality, InstrumentType } from '@opentelemetry/sdk-metrics'

type Selects = { selectAggregationTemporality(type: InstrumentType): AggregationTemporality }

/**
 * Under cumulative temporality the SDK repeats every attribute set an observable gauge ever observed, at its
 * last value. Delta sends only what the current collection observed. A gauge point carries no temporality, so
 * nothing else changes on the wire; the other instruments keep what the exporter selects.
 */
export function deltaObservableGauges<Exporter extends Selects>(exporter: Exporter): Exporter {
  const select = exporter.selectAggregationTemporality.bind(exporter)
  exporter.selectAggregationTemporality = (instrumentType) =>
    instrumentType === InstrumentType.OBSERVABLE_GAUGE
      ? AggregationTemporality.DELTA
      : select(instrumentType)
  return exporter
}
