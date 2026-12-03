/** The delivery job on fakes: no socket is opened, the gateway records what it was given. */
import { expect, test } from 'bun:test'
import { SpanStatusCode } from 'basalt-server/telemetry'
import { recordingTelemetry } from 'basalt-server/test'
import { BACKOFF_MS, deliver, startDelivery, type AttemptOutcome } from '../src/app/delivery.ts'
import { createNote, NOTE_CREATED_MESSAGE } from '../src/app/notes.ts'
import { recordingGateway } from '../src/ports/fakes.ts'
import type { Delivery } from '../src/ports/gateway.ts'
import { fakeNotePorts } from './support/ports.ts'

const ID = '00000000-0000-4000-8000-000000000002'
const down: Delivery = { ok: false, reason: 'status 503' }

async function setup(answer?: (attempt: number) => Delivery | Promise<Delivery>) {
  const gateway = recordingGateway(answer)
  const lines: string[] = []
  const counted: AttemptOutcome[] = []
  const ports = {
    ...fakeNotePorts(),
    gateway,
    log: (line: string) => lines.push(line),
    count: (outcome: AttemptOutcome) => counted.push(outcome),
  }
  await startDelivery(ports)
  await createNote(ports, { body: 'hello' })
  const row = () => ports.outbox.rows()[0]
  return { ports, gateway, lines, row, counted }
}

test('a success posts the row under its id and ends it', async () => {
  const { ports, gateway, row, lines, counted } = await setup()
  await ports.jobs.run()
  expect(counted).toEqual(['delivered'])
  expect(gateway.sent).toEqual([{ id: ID, ...NOTE_CREATED_MESSAGE }])
  expect(row()).toMatchObject({ status: 'delivered', attempts: 1, deliveredAt: ports.clock.now() })
  expect(ports.jobs.waiting()).toEqual([])
  expect(lines).toEqual([])
})

test('a failure is tried again after the backoff, with the same key', async () => {
  const { ports, gateway, row, lines } = await setup((attempt) =>
    attempt === 1 ? down : { ok: true },
  )
  await ports.jobs.run()
  expect(row()).toMatchObject({ status: 'pending', attempts: 1 })
  expect(row()?.nextAttemptAt).toEqual(new Date('2026-03-01T10:01:00.000Z'))
  expect(lines).toEqual([
    `outbox ${ID}: attempt 1 failed (status 503), next at 2026-03-01T10:01:00.000Z`,
  ])

  ports.clock.advance(59_999)
  await ports.jobs.run()
  expect(gateway.sent).toHaveLength(1)
  ports.clock.advance(1)
  await ports.jobs.run()

  expect(gateway.sent.map((message) => message.id)).toEqual([ID, ID])
  expect(row()).toMatchObject({ status: 'delivered', attempts: 2 })
  expect(ports.jobs.waiting()).toEqual([])
})

test('every attempt is a root span on the trace of its row, errored when refused', async () => {
  const telemetry = recordingTelemetry()
  try {
    const { ports } = await setup((attempt) => (attempt === 1 ? down : { ok: true }))
    await ports.jobs.run()
    ports.clock.advance(60_000)
    await ports.jobs.run()

    const traceId = ID.replaceAll('-', '')
    expect(telemetry.spans).toMatchObject(
      [SpanStatusCode.ERROR, SpanStatusCode.UNSET].map((code, index) => ({
        name: 'outbox.deliver',
        traceId,
        parentSpanId: undefined,
        attributes: { 'outbox.attempt': index + 1 },
        status: { code },
      })),
    )
  } finally {
    telemetry.stop()
  }
})

test('an attempt that throws ends its span as an error', async () => {
  const telemetry = recordingTelemetry()
  try {
    const { ports } = await setup(() => Promise.reject(new Error('gone')))
    const [job] = ports.jobs.waiting()
    await expect(deliver(ports, job?.data)).rejects.toThrow('gone')
    expect(telemetry.spans).toMatchObject([{ status: { code: SpanStatusCode.ERROR } }])
  } finally {
    telemetry.stop()
  }
})

test('gives up after the ninth attempt', async () => {
  const { ports, gateway, row, lines, counted } = await setup(() => down)
  for (const wait of [0, ...BACKOFF_MS]) {
    ports.clock.advance(wait)
    await ports.jobs.run()
  }
  expect(gateway.sent).toHaveLength(9)
  expect(new Set(gateway.sent.map((message) => message.id))).toEqual(new Set([ID]))
  expect(row()).toMatchObject({ status: 'failed', attempts: 9 })
  expect(counted).toEqual([...BACKOFF_MS.map(() => 'retried' as const), 'given_up'])
  expect(ports.jobs.waiting()).toEqual([])
  expect(lines.at(-1)).toBe(`outbox ${ID}: attempt 9 failed (status 503), given up`)
})

test('a crash between the success and the mark sends again with the same key', async () => {
  const { ports, gateway, row } = await setup()
  const mark = ports.outbox.markDelivered.bind(ports.outbox)
  let crashes = 1
  ports.outbox.markDelivered = async (id, at) => {
    if (crashes-- > 0) throw new Error('crashed before the mark')
    return mark(id, at)
  }
  await ports.jobs.run()
  expect(row()).toMatchObject({ status: 'pending', attempts: 0 })
  await ports.jobs.run()
  expect(gateway.sent.map((message) => message.id)).toEqual([ID, ID])
  expect(row()).toMatchObject({ status: 'delivered', attempts: 1 })
})

test('a job the row has moved past, or has no row, sends nothing', async () => {
  const { ports, gateway, row } = await setup(() => down)
  await ports.jobs.run()
  // The first job again, as after a crash once the failure was recorded: no second chain.
  await deliver(ports, { outboxId: ID, attempt: 0 })
  await deliver(ports, { outboxId: crypto.randomUUID(), attempt: 0 })
  expect(gateway.sent).toHaveLength(1)
  expect(ports.jobs.waiting()).toHaveLength(1)
  expect(row()).toMatchObject({ attempts: 1 })
})

test('of two runs of one attempt only one plans the next', async () => {
  const { ports, gateway, counted } = await setup(() => down)
  const job = { outboxId: ID, attempt: 0 }
  await Promise.all([deliver(ports, job), deliver(ports, job)])
  expect(gateway.sent).toHaveLength(2)
  // The note's own job, which has not run, and one next attempt.
  expect(ports.jobs.waiting()).toHaveLength(2)
  expect(counted).toEqual(['retried'])
})

test('of two successful runs of one attempt only one is counted', async () => {
  const { ports, gateway, counted, row } = await setup()
  const job = { outboxId: ID, attempt: 0 }
  await Promise.all([deliver(ports, job), deliver(ports, job)])
  expect(gateway.sent).toHaveLength(2)
  expect(row()).toMatchObject({ status: 'delivered', attempts: 1 })
  expect(counted).toEqual(['delivered'])
})

test('a job with a payload it cannot read ends at once', async () => {
  const { ports, gateway, lines } = await setup()
  await deliver(ports, { outboxId: 'nope' })
  expect(gateway.sent).toEqual([])
  expect(lines).toEqual(['outbox: dropped a delivery job with a payload it cannot read'])
})
