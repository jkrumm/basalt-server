import { expect, spyOn, test } from 'bun:test'
import { ExportResultCode } from '@opentelemetry/core'

import { exportReport, reportExports } from '../../src/telemetry/export-report.ts'

const ok = { code: ExportResultCode.SUCCESS }
const failed = (error?: Error) => ({ code: ExportResultCode.FAILED, ...(error ? { error } : {}) })
const coded = (code: string | number) => Object.assign(new Error('at otel.example.com'), { code })

function report() {
  const lines: string[] = []
  const clock = { at: 0 }
  const send = exportReport({
    signal: 'traces',
    now: () => clock.at,
    write: (line) => lines.push(line),
  })
  return { lines, clock, send }
}

test('a signal that keeps failing gets one line in ten minutes, with the count', () => {
  const { lines, clock, send } = report()
  send(failed(coded(401)))
  send(failed(coded(401)))
  clock.at = 599_999
  send(failed(coded(401)))
  expect(lines).toEqual(['telemetry: traces export failed: HTTP 401'])
  clock.at = 600_000
  send(failed(coded('ECONNREFUSED')))
  expect(lines[1]).toBe(
    'telemetry: traces export failed: ECONNREFUSED (3 failures since the last such line)',
  )
})

test('recovery is said once, and a flapping collector adds no lines within the ten minutes', () => {
  const { lines, send } = report()
  send(ok)
  for (let i = 0; i < 3; i += 1) {
    send(failed(new Error('Request timed out\nsecond line')))
    send(ok)
  }
  expect(lines).toEqual([
    'telemetry: traces export failed: Request timed out',
    'telemetry: traces export works again',
  ])
})

test('a failure without an error still gets a line', () => {
  const { lines, send } = report()
  send(failed())
  expect(lines).toEqual(['telemetry: traces export failed: unknown error'])
})

test('the SDK gets a result even when saying it throws', () => {
  using stderr = spyOn(console, 'error').mockImplementation(() => {
    throw new Error('stderr is closed')
  })
  const exporter = reportExports('logs', {
    export: (_items: string, done: (result: ReturnType<typeof failed>) => void) => done(failed()),
  })
  const results: unknown[] = []
  expect(() => exporter.export('', (result) => results.push(result))).toThrow('stderr is closed')
  expect(results).toEqual([failed()])
  expect(stderr).toHaveBeenCalledTimes(1)
})
