import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia, t } from 'elysia'
import { checkContract, sseSchema } from '../../src/elysia/index.ts'

const frame = t.Union([t.Object({ event: t.Literal('tick'), data: t.Object({ n: t.Number() }) })], {
  title: 'Tick',
})

test('a stream route answers with its frame title as text/event-stream', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sse-schema-'))
  try {
    const app = new Elysia().get(
      '/stream',
      { response: { 200: sseSchema(frame) } },
      async function* () {
        yield { event: 'tick', data: { n: 1 } }
      },
    )
    const file = join(directory, 'openapi.json')
    const options = {
      app,
      file,
      title: 'example',
      version: '1.0.0',
      contentTypes: { Tick: 'text/event-stream' },
    }
    expect(await checkContract({ ...options, write: true })).toEqual([])
    expect(await checkContract(options)).toEqual([])
    const document = JSON.parse(await Bun.file(file).text())
    expect(Object.keys(document.paths['/stream'].get.responses['200'].content)).toEqual([
      'text/event-stream',
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
