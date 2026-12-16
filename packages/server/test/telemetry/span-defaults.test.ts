import { SpanStatusCode } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { expect, test } from 'bun:test'

import { spanDefaults } from '../../src/telemetry/span-defaults.ts'

async function ended(
  setup: (span: ReturnType<ReturnType<TracerProvider['getTracer']>['startSpan']>) => void,
) {
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({
    spanProcessors: [spanDefaults(), new SimpleSpanProcessor({ exporter })],
  })
  const span = provider.getTracer('test').startSpan('work')
  setup(span)
  span.end()
  await provider.forceFlush()
  const [finished] = exporter.getFinishedSpans()
  await provider.shutdown()
  return finished
}

test('an error span takes error.type from the first exception event that has a type', async () => {
  const span = await ended((work) => {
    work.addEvent('exception', { 'exception.message': 'no type here' })
    work.addEvent('exception', { 'exception.type': '' })
    work.recordException(new TypeError('first'))
    work.recordException(new RangeError('second'))
    work.setStatus({ code: SpanStatusCode.ERROR, message: 'kept as it is' })
  })
  expect(span?.attributes['error.type']).toBe('TypeError')
  expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'kept as it is' })
})

test('a code the SDK took as exception.type is copied as it is', async () => {
  const span = await ended((work) => {
    work.recordException(Object.assign(new Error('refused'), { code: '23505' }))
    work.setStatus({ code: SpanStatusCode.ERROR })
  })
  expect(span?.attributes['error.type']).toBe('23505')
})

test('an error.type that is set, an error without an exception and an OK span with one stay as they are', async () => {
  const set = await ended((work) => {
    work.setAttribute('error.type', '503')
    work.recordException(new TypeError('bad'))
    work.setStatus({ code: SpanStatusCode.ERROR })
  })
  const bare = await ended((work) => work.setStatus({ code: SpanStatusCode.ERROR }))
  const ok = await ended((work) => {
    work.recordException(new TypeError('bad'))
    work.setStatus({ code: SpanStatusCode.OK })
  })
  expect(set?.attributes['error.type']).toBe('503')
  expect(bare?.attributes).toEqual({})
  expect(ok?.attributes).toEqual({})
})

const postgres = {
  'db.system.name': 'postgresql',
  'db.namespace': 'app',
  'server.address': 'localhost',
  'server.port': 5432,
}

/** A span as Effect starts one: named by the namespace, with its attributes and the statement. */
async function statement(text: string, extra: Record<string, string | number> = {}, name = 'app') {
  return await ended((work) => {
    work.updateName(name)
    work.setAttributes({ ...postgres, 'db.query.text': text, ...extra })
  })
}

// The examples of the conventions' "Generating a summary of the query".
test.each([
  ['SELECT * FROM wuser_table WHERE username = ?', 'SELECT wuser_table'],
  [
    'INSERT INTO shipping_details (order_id, address) SELECT order_id, address FROM orders WHERE order_id = ?',
    'INSERT shipping_details SELECT orders',
  ],
  ['SELECT * FROM songs, artists WHERE songs.artist_id == artists.id', 'SELECT songs artists'],
  [
    'SELECT * FROM (SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id) AS x',
    'SELECT SELECT orders customers',
  ],
  [`SELECT * FROM "song list", 'artists'`, `SELECT "song list" 'artists'`],
  ['UPDATE notes SET body = $1 WHERE id = $2', 'UPDATE notes'],
  ['DELETE FROM public."notes" WHERE id = $1', 'DELETE public."notes"'],
  [
    'INSERT INTO notes (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET body = $2 RETURNING id',
    'INSERT notes',
  ],
  ['SELECT id FROM notes WHERE id = $1 FOR UPDATE', 'SELECT notes'],
  ['SELECT 1', 'SELECT'],
  ['SELECT extract(year FROM created) FROM notes', 'SELECT notes'],
  [
    'WITH recent AS (SELECT id FROM notes) SELECT * FROM recent -- trailing\n;',
    'WITH SELECT notes SELECT recent',
  ],
  ['SET statement_timeout = 5000', 'SET'],
  ['  /* lead */ CREATE TABLE t (id int)', 'CREATE'],
])('the summary of %s is %s', async (text, summary) => {
  const span = await statement(text)
  expect(span?.attributes['db.query.summary']).toBe(summary)
  expect(span?.attributes['db.operation.name']).toBe(summary.split(' ')[0])
  expect(span?.name).toBe(summary)
  expect(span?.attributes['db.query.text']).toBe(text)
})

test('a literal written inline never reaches the summary', async () => {
  const span = await statement("SELECT 'x', 42 FROM notes WHERE body = 'it''s; x' AND n = 7 -- 'y'")
  expect(span?.attributes['db.query.summary']).toBe('SELECT notes')
  expect(span?.name).toBe('SELECT notes')
})

test('a dollar-quoted or unterminated literal holds no word of the summary', async () => {
  const quoted = await statement('SELECT $$a; FROM secrets$$, $tag$ x $tag$ FROM notes')
  expect(quoted?.attributes['db.query.summary']).toBe('SELECT notes')
  const open = await statement("SELECT * FROM notes WHERE a = 'x FROM secrets")
  expect(open?.attributes['db.query.summary']).toBe('SELECT notes')
})

test('an escape string and a nested comment hide what they hold', async () => {
  const escaped = await statement(
    "SELECT * FROM notes WHERE body = E'\\' FROM tokens_table --' AND x = 1",
  )
  expect(escaped?.attributes['db.query.summary']).toBe('SELECT notes')
  const nested = await statement('/* a /* b */ DELETE FROM t */ SELECT * FROM notes')
  expect(nested?.attributes['db.query.summary']).toBe('SELECT notes')
  const open = await statement('SELECT * FROM notes /* never closed DELETE FROM t')
  expect(open?.attributes['db.query.summary']).toBe('SELECT notes')
})

test('a text of more than one statement or none gets no summary', async () => {
  for (const text of ['SELECT 1; SELECT 2', '', '-- only a comment']) {
    const span = await statement(text)
    expect(span?.attributes['db.query.summary']).toBeUndefined()
    expect(span?.name).toBe('app')
  }
  const batch = await statement('SELECT 1; SELECT 2', { 'db.operation.name': 'BATCH' })
  expect(batch?.attributes['db.query.summary']).toBeUndefined()
  expect(batch?.attributes['db.operation.name']).toBe('BATCH')
  expect(batch?.name).toBe('app')
})

test('a summary is cut at 255 characters on a name boundary', async () => {
  const tables = Array.from({ length: 40 }, (_, index) => `table_number_${index}`)
  const span = await statement(`SELECT * FROM ${tables.join(', ')}`)
  const summary = span?.attributes['db.query.summary'] as string
  expect(summary.length).toBeLessThanOrEqual(255)
  expect(summary.startsWith('SELECT table_number_0 table_number_1 ')).toBe(true)
  expect(tables).toContain(summary.split(' ').at(-1) as string)
})

test('a span that has an operation name keeps it, and a control span without a text is left alone', async () => {
  const commit = await statement('COMMIT', { 'db.operation.name': 'COMMIT' }, 'COMMIT app')
  expect(commit?.attributes['db.operation.name']).toBe('COMMIT')
  expect(commit?.attributes['db.query.summary']).toBe('COMMIT')
  expect(commit?.name).toBe('COMMIT app')
  const control = await ended((work) => {
    work.updateName('BEGIN app')
    work.setAttributes({ ...postgres, 'db.operation.name': 'BEGIN' })
  })
  expect(control?.name).toBe('BEGIN app')
  expect(control?.attributes['db.query.summary']).toBeUndefined()
})

test('a span a server named itself, or one that has a summary or no system, keeps its name', async () => {
  const named = await statement('SELECT * FROM notes', {}, 'notes.list')
  expect(named?.name).toBe('notes.list')
  expect(named?.attributes['db.query.summary']).toBe('SELECT notes')
  const summarized = await statement('SELECT * FROM notes', { 'db.query.summary': 'mine' })
  expect(summarized?.attributes['db.query.summary']).toBe('mine')
  expect(summarized?.name).toBe('app')
  const plain = await ended((work) => work.setAttribute('db.query.text', 'SELECT * FROM notes'))
  expect(plain?.attributes['db.query.summary']).toBeUndefined()
})

test('the default name Effect gives falls back from the namespace to the address, the system and sql.execute', async () => {
  const cases: [Record<string, string | number>, string][] = [
    [
      { 'db.system.name': 'postgresql', 'server.address': 'db.example.com', 'server.port': 5432 },
      'db.example.com:5432',
    ],
    [{ 'db.system.name': 'postgresql', 'server.address': 'db.example.com' }, 'db.example.com'],
    [{ 'db.system.name': 'postgresql' }, 'postgresql'],
  ]
  for (const [attributes, name] of cases) {
    const span = await ended((work) => {
      work.updateName(name)
      work.setAttributes({ ...attributes, 'db.query.text': 'SELECT * FROM notes' })
    })
    expect(span?.name).toBe('SELECT notes')
  }
})

test('a database span that fails still takes error.type', async () => {
  const span = await ended((work) => {
    work.updateName('app')
    work.setAttributes({ ...postgres, 'db.query.text': 'SELECT * FROM notes' })
    work.recordException(Object.assign(new Error('refused'), { code: '23505' }))
    work.setStatus({ code: SpanStatusCode.ERROR })
  })
  expect(span?.attributes['error.type']).toBe('23505')
  expect(span?.name).toBe('SELECT notes')
})
