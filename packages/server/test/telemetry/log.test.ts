import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import { createLog, SeverityNumber, withSpan, type LogLine } from '../../src/telemetry/index.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../../src/test-kit/telemetry.ts'

let recording: RecordingTelemetry

beforeEach(() => {
  recording = recordingTelemetry()
})

afterEach(() => recording.stop())

test('a record inside withSpan carries that span, and the console line is the message and its attributes', async () => {
  const printed = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const log = createLog({ scope: 'example' })
    await withSpan('work', {}, () => {
      log.info('done', { count: 2, ok: true, name: 'a', skipped: undefined, nested: { a: 1 } })
    })
    const [span] = recording.spans
    expect(span).toBeDefined()
    expect(recording.logs).toMatchObject([
      {
        body: 'done',
        scope: 'example',
        traceId: span?.traceId,
        spanId: span?.spanId,
        attributes: { count: 2, ok: true, name: 'a', nested: '{"a":1}' },
      },
    ])
    expect(recording.logs[0]?.attributes).not.toHaveProperty('skipped')
    expect(printed).toHaveBeenCalledWith(
      'done {"count":2,"ok":true,"name":"a","nested":"{\\"a\\":1}"}',
    )
  } finally {
    printed.mockRestore()
  }
})

test('an Error attribute becomes the three exception keys, and the console line leaves out the stack', () => {
  const printed = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const error = new RangeError('too far')
    createLog({ scope: 'example' }).error('failed', { error })
    expect(recording.logs[0]?.attributes).toEqual({
      'exception.type': 'RangeError',
      'exception.message': 'too far',
      'exception.stacktrace': error.stack,
    })
    expect(printed).toHaveBeenCalledWith(
      'failed {"exception.type":"RangeError","exception.message":"too far"}',
    )
  } finally {
    printed.mockRestore()
  }
})

test('only the first Error is expanded, a later one is JSON', () => {
  const log = createLog({ scope: 'example', console: false })
  log.error('failed', { first: new TypeError('a'), second: new Error('b') })
  expect(recording.logs[0]?.attributes).toMatchObject({
    'exception.type': 'TypeError',
    second: '{}',
  })
})

test('each level has its severity and the console method of its level', () => {
  const methods = ['debug', 'log', 'warn', 'error'] as const
  const spies = methods.map((method) => spyOn(console, method).mockImplementation(() => {}))
  try {
    const log = createLog({ scope: 'example' })
    log.debug('d')
    log.info('i')
    log.warn('w')
    log.error('e')
    expect(
      recording.logs.map(({ severityNumber, severityText }) => [severityNumber, severityText]),
    ).toEqual([
      [SeverityNumber.DEBUG, 'DEBUG'],
      [SeverityNumber.INFO, 'INFO'],
      [SeverityNumber.WARN, 'WARN'],
      [SeverityNumber.ERROR, 'ERROR'],
    ])
    expect(spies.map((spy) => spy.mock.calls)).toEqual([[['d']], [['i']], [['w']], [['e']]])
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
})

test('console false writes no line and still records', () => {
  const spies = (['debug', 'log', 'warn', 'error'] as const).map((method) =>
    spyOn(console, method).mockImplementation(() => {}),
  )
  try {
    createLog({ scope: 'example', console: false }).warn('quiet')
    expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([])
    expect(recording.logs).toMatchObject([{ body: 'quiet' }])
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
})

test('a writer gets the line with the raw attributes in place of the console', () => {
  const printed = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const lines: LogLine[] = []
    const error = new Error('x')
    createLog({ scope: 'example', console: (line) => lines.push(line) }).info('seen', { error })
    expect(lines).toEqual([{ level: 'info', message: 'seen', attributes: { error } }])
    expect(printed).not.toHaveBeenCalled()
    expect(recording.logs).toHaveLength(1)
  } finally {
    printed.mockRestore()
  }
})

test('with no provider a call does not throw', () => {
  recording.stop()
  const printed = spyOn(console, 'log').mockImplementation(() => {})
  try {
    expect(() => createLog({ scope: 'example' }).info('alone', { a: 1 })).not.toThrow()
    expect(printed).toHaveBeenCalledWith('alone {"a":1}')
  } finally {
    printed.mockRestore()
    recording = recordingTelemetry()
  }
})

test('an attribute that cannot be serialised is written as its string form', () => {
  const circular: Record<string, unknown> = {}
  circular['self'] = circular
  createLog({ scope: 'example', console: false }).info('loop', { circular, fn: () => 1 })
  expect(recording.logs[0]?.attributes).toMatchObject({ circular: '[object Object]' })
})
