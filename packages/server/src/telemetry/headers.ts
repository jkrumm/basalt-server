/** `OTEL_EXPORTER_OTLP_HEADERS` into the `headers` option of `startTelemetry`. */

/**
 * `name=value` pairs separated by commas, as the OpenTelemetry variable of this name is written: a pair splits at its
 * first `=`, name and value are trimmed, the value is percent-decoded, and a blank pair (a trailing comma) is skipped.
 * Throws one line that names the entry (counted over the non-blank pairs, from 1) and never quotes a value.
 */
export function parseOtlpHeaders(value: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  const pairs = (value ?? '').split(',').filter((pair) => pair.trim() !== '')
  for (const [index, pair] of pairs.entries()) {
    const at = pair.indexOf('=')
    const name = pair.slice(0, at).trim()
    if (at < 0 || name === '') throw new Error(`entry ${index + 1}: expected name=value`)
    try {
      headers[name] = decodeURIComponent(pair.slice(at + 1).trim())
    } catch {
      throw new Error(`entry ${index + 1}: the value is not percent-encoded`)
    }
  }
  return headers
}
