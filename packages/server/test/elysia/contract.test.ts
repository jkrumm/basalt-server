import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia, t, type AnyElysia } from 'elysia'
import { checkContract, Problem } from '../../src/elysia/index.ts'

const directory = await mkdtemp(join(tmpdir(), 'contract-'))
afterAll(() => rm(directory, { recursive: true, force: true }))

const item = t.Object({ id: t.String() })
const info = { title: 'example', version: '1.0.0' }

const good = () =>
  new Elysia()
    .get('/items', { response: { 200: t.Array(item), 401: Problem } }, () => [{ id: 'a' }])
    .get('/stream', { response: { 200: t.Object({ n: t.Number() }, { title: 'Tick' }) } }, () => ({
      n: 1,
    }))
    .get('/health', { response: { 200: item, 503: item } }, () => ({ id: 'ok' }))

const options = (app: AnyElysia, name: string, extra: Record<string, unknown> = {}) => ({
  app,
  file: join(directory, `${name}.json`),
  contentTypes: { Tick: 'text/event-stream' },
  nonProblem: ['GET /health 503'],
  ...info,
  ...extra,
})

test('writes the document, then passes twice in a row on a byte-stable file', async () => {
  const wanted = options(good(), 'stable')
  expect(await checkContract({ ...wanted, write: true })).toEqual([])
  const bytes = await Bun.file(wanted.file).text()
  expect(await checkContract(wanted)).toEqual([])
  expect(await checkContract(wanted)).toEqual([])
  expect(await Bun.file(wanted.file).text()).toBe(bytes)
  const document = JSON.parse(bytes)
  expect(document.info).toEqual(info)
  expect(Object.keys(document.paths['/items'].get.responses['401'].content)).toEqual([
    'application/problem+json',
  ])
  expect(Object.keys(document.paths['/stream'].get.responses['200'].content)).toEqual([
    'text/event-stream',
  ])
})

test('auth none leaves the security fields out, bearer (the default) declares them', async () => {
  const none = options(good(), 'none', { auth: 'none' })
  expect(await checkContract({ ...none, write: true })).toEqual([])
  const open = JSON.parse(await Bun.file(none.file).text())
  expect(open).not.toHaveProperty('security')
  expect(open.components).not.toHaveProperty('securitySchemes')
  const guarded = options(good(), 'guarded')
  await checkContract({ ...guarded, write: true })
  const document = JSON.parse(await Bun.file(guarded.file).text())
  expect(document.security).toEqual([{ bearer: [] }])
  expect(document.components.securitySchemes).toEqual({
    bearer: { type: 'http', scheme: 'bearer' },
  })
})

test('a changed route fails with the first differing byte, and the write mends it', async () => {
  const wanted = options(good(), 'changed')
  await checkContract({ ...wanted, write: true })
  const scratch = new Elysia()
    .get(
      '/items',
      { response: { 200: t.Array(t.Object({ id: t.String(), extra: t.Number() })), 401: Problem } },
      () => [],
    )
    .get('/stream', { response: { 200: t.Object({ n: t.Number() }, { title: 'Tick' }) } }, () => ({
      n: 1,
    }))
    .get('/health', { response: { 200: item, 503: item } }, () => ({ id: 'ok' }))
  const [problem, ...rest] = await checkContract({ ...wanted, app: scratch })
  expect(problem).toContain('differs from the routes at byte')
  expect(rest).toEqual([])
  expect(await checkContract({ ...wanted, app: scratch, write: true })).toEqual([])
  expect(await checkContract({ ...wanted, app: scratch })).toEqual([])
})

test('a missing file fails', async () => {
  const [problem] = await checkContract(options(good(), 'missing'))
  expect(problem).toContain('differs from the routes at byte 0')
})

test('a JSON route with no response schema fails, and nothing is written', async () => {
  const app = good().get('/bare', () => ({ any: 'thing' }))
  const wanted = options(app, 'bare')
  expect(await checkContract({ ...wanted, write: true })).toEqual([
    'GET /bare: no response schema for a 2xx answer',
  ])
  expect(await Bun.file(wanted.file).exists()).toBe(false)
})

test('a route with only error schemas fails, a hidden route is left out', async () => {
  const app = good()
    .get('/only-errors', { response: { 404: Problem } }, () => 'x')
    .get('/hidden', { detail: { hide: true } }, () => 'x')
  expect(await checkContract(options(app, 'errors'))).toEqual([
    'GET /only-errors: no response schema for a 2xx answer',
  ])
})

test('a route documented by detail.responses alone declares its 2xx answer and keeps its media type', async () => {
  const image = { description: 'an image', content: { 'image/png': {} } }
  const app = good().get('/img', { detail: { responses: { 200: image } } }, () => new Response())
  const wanted = options(app, 'image')
  expect(await checkContract({ ...wanted, write: true })).toEqual([])
  const document = JSON.parse(await Bun.file(wanted.file).text())
  expect(Object.keys(document.paths['/img'].get.responses['200'].content)).toEqual(['image/png'])
})

test('detail.responses with no 2xx, or under a response map, declares no 2xx answer', async () => {
  const answer = { description: 'x', content: {} }
  const app = good()
    .get('/missing', { detail: { responses: { 302: answer } } }, () => new Response())
    .get(
      '/replaced',
      { response: { 404: Problem }, detail: { responses: { 200: answer } } },
      () => 'x',
    )
  const found = await checkContract(options(app, 'detail'))
  expect(found.filter((line) => line.includes('2xx answer'))).toEqual([
    'GET /missing: no response schema for a 2xx answer',
    'GET /replaced: no response schema for a 2xx answer',
  ])
})

test('a non-2xx answer that is no problem document fails, unless it is listed', async () => {
  const app = good().get('/odd', { response: { 200: item, 409: item } }, () => ({ id: 'x' }))
  const [problem, ...rest] = await checkContract(options(app, 'odd'))
  expect(problem).toContain('GET /odd 409: an error answer is a problem document')
  expect(rest).toEqual([])
  expect(
    await checkContract({
      ...options(app, 'odd'),
      write: true,
      nonProblem: ['GET /health 503', 'GET /odd 409'],
    }),
  ).toEqual([])
})

test('two builds that differ fail', async () => {
  let builds = 0
  const app = new Elysia().get(
    '/a',
    { response: { 200: t.Object({}, { title: 'Tick' }) } },
    () => ({}),
  )
  const unstable = {
    get Tick() {
      builds += 1
      return `text/event-stream; build=${builds}`
    },
  }
  expect(
    await checkContract({ ...options(app, 'unstable', { contentTypes: unstable }), write: true }),
  ).toEqual(['two builds of one run differ'])
})
