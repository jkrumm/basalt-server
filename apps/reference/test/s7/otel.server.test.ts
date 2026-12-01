/** Spike S7, item 6: pg-boss emits spans through the global OpenTelemetry API once a provider is registered. */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { trace } from '@opentelemetry/api'
import { createJobs } from '../../src/adapters/pgboss-jobs.ts'
import { SCHEMA, startS7Cluster, type S7Cluster } from './cluster.ts'

// A recording tracer of a few lines, so the test needs no SDK package.
const names: string[] = []
const span: Record<string, unknown> = {}
for (const method of [
  'setAttribute',
  'setAttributes',
  'addEvent',
  'setStatus',
  'updateName',
  'addLink',
  'addLinks',
]) {
  span[method] = () => span
}
span['end'] = () => {}
span['isRecording'] = () => false
span['recordException'] = () => {}
span['spanContext'] = () => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 })
const tracer = {
  startSpan: (name: string) => (names.push(name), span),
  startActiveSpan: (name: string, ...rest: unknown[]) => (
    names.push(name),
    (rest.at(-1) as (s: unknown) => unknown)(span)
  ),
}

let c: S7Cluster
beforeAll(async () => {
  c = await startS7Cluster()
}, 60_000)
afterAll(async () => c?.stop())

test('without a provider nothing is recorded; with one, send and process spans appear', async () => {
  const jobs = createJobs({
    url: c.roleUrl,
    driver: 'bun-sql',
    schema: SCHEMA,
    max: 3,
    applicationName: 's7-otel',
    options: { createSchema: false },
  })
  await jobs.start()
  await jobs.boss.createQueue('otel')
  await jobs.boss.send('otel', { a: 1 })
  expect(names).toEqual([])
  trace.setGlobalTracerProvider({ getTracer: () => tracer } as never)
  const done = Promise.withResolvers<void>()
  await jobs.boss.work('otel', { pollingIntervalSeconds: 0.5 }, async () => done.resolve())
  await jobs.boss.send('otel', { a: 2 })
  await done.promise
  await Bun.sleep(300)
  console.log('OTEL SPAN NAMES', JSON.stringify([...new Set(names)]))
  expect(names.length).toBeGreaterThan(0)
  await jobs.stop()
}, 60_000)
