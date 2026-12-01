import { expect, test } from 'bun:test'

import { recordingFetch } from '../../src/test-kit/index.ts'

test('records method, URL, headers and body text, and answers with the handler', async () => {
  const platform = globalThis.fetch
  const recorder = recordingFetch(async (request) => new Response(await request.text()))
  const response = await recorder.fetch('https://api.example.com/send?n=1', {
    method: 'POST',
    headers: { Authorization: 'Bearer example', 'Content-Type': 'application/json' },
    body: '{"count":1}',
  })
  expect(await response.text()).toBe('{"count":1}')
  expect(recorder.calls).toEqual([
    {
      method: 'POST',
      url: 'https://api.example.com/send?n=1',
      headers: { authorization: 'Bearer example', 'content-type': 'application/json' },
      body: '{"count":1}',
    },
  ])
  expect(globalThis.fetch).toBe(platform)
})

test('takes a URL or a Request, in the order of the calls', async () => {
  const recorder = recordingFetch(() => new Response(null, { status: 204 }))
  const injected: typeof fetch = recorder.fetch
  injected.preconnect('https://example.com')
  await injected(new URL('https://example.com/first'))
  await injected(new Request('https://example.com/second', { method: 'DELETE' }))
  expect(recorder.calls.map(({ method, url, body }) => [method, url, body])).toEqual([
    ['GET', 'https://example.com/first', ''],
    ['DELETE', 'https://example.com/second', ''],
  ])
})

test('a handler that throws fails the call, which is still recorded', async () => {
  const recorder = recordingFetch(() => Promise.reject(new Error('connection refused')))
  expect(await recorder.fetch('https://example.com/').catch(String)).toBe(
    'Error: connection refused',
  )
  expect(recorder.calls).toHaveLength(1)
})
