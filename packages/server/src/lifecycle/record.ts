import { logs, SeverityNumber, type Attributes } from '@opentelemetry/api'

/**
 * One record on the global logger. A body never holds an error's message: that is `exception.message`, which
 * `dropLogErrorMessages` drops. A throw
 * (a processor may) is dropped, so no exit depends on telemetry.
 */
export function record(
  event: string,
  severityNumber: SeverityNumber,
  body: string,
  attributes: () => Attributes = () => ({}),
) {
  try {
    logs.getLogger('basalt-server/lifecycle').emit({
      severityNumber,
      severityText: SeverityNumber[severityNumber],
      body,
      attributes: { 'basalt.lifecycle.event': event, ...attributes() },
    })
  } catch {
    // dropped
  }
}
