/** The summary routes on fakes, through `handle`: what they take, what they answer, and the 503 of a service that is away. */
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import { recordingSummaries } from '../src/services/fakes.ts'
import { createNote } from '../src/services/notes.ts'
import { summariesOff, SummaryUnavailable } from '../src/services/summary.ts'
import { fakeApp, TOKEN } from './support/app.ts'

const NOT_THERE = '00000000-0000-4000-8000-0000000000ff'

async function setup(options: Parameters<typeof fakeApp>[0] = {}) {
  const fake = await fakeApp(options)
  const note = await fake.services.run(createNote({ body: 'hello there, a long note' }))
  const call = (path: string, init: { body?: string; json?: boolean } = {}) =>
    fake.app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(init.json === false ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
    )
  return { ...fake, note, call }
}

test('summarizes a note; the body may be left out, or empty', async () => {
  const summaries = recordingSummaries()
  const { call, note } = await setup({ summaries: summaries.layer })

  for (const init of [{}, { json: false }, { body: '' }, { body: '{}' }]) {
    const response = await call(`/notes/${note.id}/summary`, init)
    expect([response.status, await response.json()]).toEqual([
      200,
      { id: note.id, summary: 'hello there, a l' },
    ])
  }
  expect(summaries.asked).toEqual(Array.from({ length: 4 }, () => ({ text: note.body })))
})

test('passes maxWords on, within its limits', async () => {
  const summaries = recordingSummaries()
  const { call, note } = await setup({ summaries: summaries.layer })
  expect((await call(`/notes/${note.id}/summary`, { body: '{"maxWords":20}' })).status).toBe(200)
  expect(summaries.asked).toEqual([{ text: note.body, maxWords: 20 }])
  for (const body of ['{"maxWords":4}', '{"maxWords":201}', '{"maxWords":"ten"}']) {
    const response = await call(`/notes/${note.id}/summary`, { body })
    expect(response.status).toBe(422)
  }
  expect((await call(`/notes/${note.id}/summary`, { body: '{' })).status).toBe(400)
  expect(summaries.asked).toHaveLength(1)
})

test('answers 404 for a note that is not there and 422 for an id that is no UUID', async () => {
  const { call } = await setup()
  const missing = await call(`/notes/${NOT_THERE}/summary`)
  expect([missing.status, ((await missing.json()) as { type: string }).type]).toEqual([
    404,
    'note_not_found',
  ])
  expect((await call('/notes/nope/summary')).status).toBe(422)
})

test('summarizes several notes in the order asked, and refuses none or too many', async () => {
  const { call, note, services } = await setup()
  const other = await services.run(createNote({ body: 'second note body' }))
  const response = await call('/notes/summaries', {
    body: JSON.stringify({ ids: [other.id, note.id], maxWords: 10 }),
  })
  expect([response.status, await response.json()]).toEqual([
    200,
    {
      summaries: [
        { id: other.id, summary: 'second note body' },
        { id: note.id, summary: 'hello there, a l' },
      ],
    },
  ])
  for (const ids of [[], Array.from({ length: 21 }, () => note.id)]) {
    expect((await call('/notes/summaries', { body: JSON.stringify({ ids }) })).status).toBe(422)
  }
})

test.each([
  ['a service that is not configured', summariesOff],
  [
    'a service that fails',
    recordingSummaries(() => Effect.fail(new SummaryUnavailable({ reason: 'rate_limited' }))).layer,
  ],
])(
  '%s answers a 503 problem with nothing of the reason, and reports nothing',
  async (_name, summaries) => {
    const { call, note, reported } = await setup({ summaries })
    const response = await call(`/notes/${note.id}/summary`)
    expect([response.status, response.headers.get('content-type')]).toEqual([
      503,
      'application/problem+json',
    ])
    const body = await response.text()
    expect(JSON.parse(body)).toEqual({
      type: 'summary_unavailable',
      title: 'Service Unavailable',
      status: 503,
      detail: 'The summary service cannot answer now.',
    })
    expect(body).not.toMatch(/rate|configured/)
    expect(reported).toEqual([])
  },
)
