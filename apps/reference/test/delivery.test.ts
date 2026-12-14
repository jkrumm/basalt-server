/** The delivery job on fakes: no socket is opened, the gateway records what it was given. */
import { SeverityNumber, SpanKind, SpanStatusCode } from 'basalt-server/telemetry'
import { recordingTelemetry } from 'basalt-server/test'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import { NOTE_CREATED_MESSAGE } from '../src/core/notes.ts'
import { BACKOFF_MS, DELIVERY_QUEUE, type Delivery } from '../src/core/outbox.ts'
import { Attempts, deliver, deliveryLayer } from '../src/services/delivery.ts'
import { Jobs } from '../src/services/jobs.ts'
import { createNote } from '../src/services/notes.ts'
import * as Layer from 'effect/Layer'
import { OutboxStore } from '../src/services/outbox.ts'
import { fakeServices, START } from './support/services.ts'

const ID = '00000000-0000-4000-8000-000000000002'
const down: Delivery = { ok: false, reason: 'status 503' }

async function setup(answer?: (attempt: number) => Delivery) {
  const services = await fakeServices(answer ? { gateway: answer } : {})
  await services.run(Jobs.use((jobs) => jobs.work(DELIVERY_QUEUE, deliver)))
  await services.run(createNote({ body: 'hello' }))
  const row = () => services.outbox.rows()[0]
  const work = () => services.run(services.jobs.run)
  return { ...services, row, work }
}

test('a success posts the row under its id and ends it', async () => {
  const { gateway, row, lines, attempts, jobs, work } = await setup()
  await work()
  expect(attempts.counted).toEqual(['delivered'])
  expect(gateway.sent).toEqual([{ id: ID, ...NOTE_CREATED_MESSAGE }])
  expect(row()).toMatchObject({ status: 'delivered', attempts: 1, deliveredAt: new Date(START) })
  expect(jobs.waiting()).toEqual([])
  expect(lines).toEqual([])
})

test('a failure is tried again after the backoff, with the same key', async () => {
  const { gateway, row, lines, jobs, work, advance } = await setup((attempt) =>
    attempt === 1 ? down : { ok: true },
  )
  await work()
  expect(row()).toMatchObject({ status: 'pending', attempts: 1 })
  expect(row()?.nextAttemptAt).toEqual(new Date('2026-03-01T10:01:00.000Z'))
  expect(lines).toEqual([
    `outbox ${ID}: attempt 1 failed (status 503), next at 2026-03-01T10:01:00.000Z`,
  ])

  await advance(59_999)
  await work()
  expect(gateway.sent).toHaveLength(1)
  await advance(1)
  await work()

  expect(gateway.sent.map((message) => message.id)).toEqual([ID, ID])
  expect(row()).toMatchObject({ status: 'delivered', attempts: 2 })
  expect(jobs.waiting()).toEqual([])
})

test('every attempt is a root span on the trace of its row, errored when refused', async () => {
  const telemetry = recordingTelemetry()
  try {
    const { work, advance } = await setup((attempt) => (attempt === 1 ? down : { ok: true }))
    await work()
    await advance(60_000)
    await work()

    const traceId = ID.replaceAll('-', '')
    expect(telemetry.spans).toMatchObject(
      [SpanStatusCode.ERROR, SpanStatusCode.UNSET].map((code, index) => ({
        name: 'outbox.deliver',
        traceId,
        kind: SpanKind.CONSUMER,
        parentSpanId: undefined,
        attributes: { 'outbox.attempt': index + 1 },
        status: { code },
      })),
    )
  } finally {
    telemetry.stop()
  }
})

test('an attempt that dies ends its span as an error', async () => {
  const telemetry = recordingTelemetry()
  try {
    const { jobs, run } = await setup(() => {
      throw new Error('gone')
    })
    const [job] = jobs.waiting()
    await expect(run(deliver(job?.data))).rejects.toThrow('gone')
    expect(telemetry.spans).toMatchObject([{ status: { code: SpanStatusCode.ERROR } }])
  } finally {
    telemetry.stop()
  }
})

test('gives up after the ninth attempt', async () => {
  const { gateway, row, lines, attempts, jobs, work, advance } = await setup(() => down)
  for (const wait of [0, ...BACKOFF_MS]) {
    await advance(wait)
    await work()
  }
  expect(gateway.sent).toHaveLength(9)
  expect(new Set(gateway.sent.map((message) => message.id))).toEqual(new Set([ID]))
  expect(row()).toMatchObject({ status: 'failed', attempts: 9 })
  expect(attempts.counted).toEqual([...BACKOFF_MS.map(() => 'retried' as const), 'given_up'])
  expect(jobs.waiting()).toEqual([])
  expect(lines.at(-1)).toBe(`outbox ${ID}: attempt 9 failed (status 503), given up`)
})

test('a crash between the success and the mark sends again with the same key', async () => {
  const services = await fakeServices()
  let crashes = 1
  const crashing = Effect.gen(function* () {
    const rows = yield* OutboxStore
    return OutboxStore.of({
      ...rows,
      markDelivered: (id, at) =>
        crashes-- > 0
          ? Effect.die(new Error('crashed before the mark'))
          : rows.markDelivered(id, at),
    })
  })
  await services.run(
    Jobs.use((jobs) =>
      jobs.work(DELIVERY_QUEUE, (data) =>
        Effect.provideServiceEffect(deliver(data), OutboxStore, crashing),
      ),
    ),
  )
  await services.run(createNote({ body: 'hello' }))
  await services.run(services.jobs.run)
  expect(services.outbox.rows()[0]).toMatchObject({ status: 'pending', attempts: 0 })
  await services.run(services.jobs.run)
  expect(services.gateway.sent.map((message) => message.id)).toEqual([ID, ID])
  expect(services.outbox.rows()[0]).toMatchObject({ status: 'delivered', attempts: 1 })
})

test('a job the row has moved past, or has no row, sends nothing', async () => {
  const { gateway, row, jobs, work, run } = await setup(() => down)
  await work()
  // The first job again, as after a crash once the failure was recorded: no second chain.
  await run(deliver({ outboxId: ID, attempt: 0 }))
  await run(deliver({ outboxId: crypto.randomUUID(), attempt: 0 }))
  expect(gateway.sent).toHaveLength(1)
  expect(jobs.waiting()).toHaveLength(1)
  expect(row()).toMatchObject({ attempts: 1 })
})

test('of two runs of one attempt only one plans the next', async () => {
  const { gateway, attempts, jobs, run } = await setup(() => down)
  const job = { outboxId: ID, attempt: 0 }
  await Promise.all([run(deliver(job)), run(deliver(job))])
  expect(gateway.sent).toHaveLength(2)
  // The note's own job, which has not run, and one next attempt.
  expect(jobs.waiting()).toHaveLength(2)
  expect(attempts.counted).toEqual(['retried'])
})

test('of two successful runs of one attempt only one is counted', async () => {
  const { gateway, attempts, row, run } = await setup()
  const job = { outboxId: ID, attempt: 0 }
  await Promise.all([run(deliver(job)), run(deliver(job))])
  expect(gateway.sent).toHaveLength(2)
  expect(row()).toMatchObject({ status: 'delivered', attempts: 1 })
  expect(attempts.counted).toEqual(['delivered'])
})

test('a job with a payload it cannot read ends at once', async () => {
  const { gateway, lines, run } = await setup()
  await run(deliver({ outboxId: 'nope' }))
  expect(gateway.sent).toEqual([])
  expect(lines).toEqual(['outbox: dropped a delivery job with a payload it cannot read'])
})

test('without a gateway no worker runs, and the process says so once', async () => {
  const services = await fakeServices()
  await services.run(Effect.scoped(Layer.build(deliveryLayer(undefined))))
  await services.run(createNote({ body: 'kept pending' }))
  await services.run(services.jobs.run)
  expect(services.lines).toEqual([
    'delivery is off: EMAIL_GATEWAY_URL is unset, outbox rows stay pending',
  ])
  expect(services.outbox.rows()).toMatchObject([{ status: 'pending', attempts: 0 }])
  expect(services.jobs.waiting()).toHaveLength(1)
})

test('a row given up leaves one ERROR log record, and a retry leaves none', async () => {
  const telemetry = recordingTelemetry()
  try {
    const services = await fakeServices({ gateway: () => down })
    // The counter of the process, not the recording one: it is what writes the log record.
    await services.run(
      Jobs.use((jobs) => jobs.work(DELIVERY_QUEUE, deliver)).pipe(Effect.provide(Attempts.layer)),
    )
    await services.run(createNote({ body: 'hello' }))
    for (const wait of [0, ...BACKOFF_MS.slice(0, -1)]) {
      await services.advance(wait)
      await services.run(services.jobs.run)
    }
    expect(telemetry.logs).toEqual([])
    await services.advance(BACKOFF_MS.at(-1) ?? 0)
    await services.run(services.jobs.run)
    expect(telemetry.logs).toMatchObject([
      {
        body: 'outbox message given up',
        severityNumber: SeverityNumber.ERROR,
        severityText: 'ERROR',
        scope: 'basalt-reference',
      },
    ])
  } finally {
    telemetry.stop()
  }
})
